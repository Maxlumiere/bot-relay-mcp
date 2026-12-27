# relay CLI (v2.1)

One unified entry point with six subcommands. Invoke as `relay <subcommand>`.

## Migration notes (v2.1 Phase 4h)

- `bin/relay-backup` → `relay backup` (same flags, same exit-code contract).
- `bin/relay-restore` → `relay restore` (same flags, same exit-code contract).
- The standalone bins were removed from `package.json "bin"` when `relay` was added. Update any shell scripts that invoked the old names.

## `relay doctor`

Runs a battery of diagnostic checks against your local install. Each check prints `PASS`, `WARN`, or `FAIL`. Exit code is 0 iff zero `FAIL`s (warns are advisory).

```
$ relay doctor
=== relay doctor ===
  PASS  config.json: valid (~/.bot-relay/config.json)
  PASS  schema_info: version=1 (matches CURRENT_SCHEMA_VERSION)
  PASS  dir perms (~/.bot-relay): 0700
  PASS  db perms (~/.bot-relay/relay.db): 0600
  PASS  disk space: 84201 MB free on ~/.bot-relay
  PASS  daemon /health: responding on http://127.0.0.1:3777 (version=2.0.2, protocol_version=2.1.0)
  PASS  Claude Code hooks: SessionStart + PostToolUse + Stop all configured

Result: healthy
```

Checks: config.json shape + validation; `schema_info.version` matches `CURRENT_SCHEMA_VERSION`; start tokens (legacy form), see `docs/deployment.md`; DB + parent dir perms; disk space >100MB; the durability marker beside the DB (a WARN with what to do, read from the file, so also with the daemon down; see `docs/deployment.md`); optional `/health` probe, and from it the daemon's `durability` on its own row (`ok`, `not-applicable` or absent PASS; `failed`, `unavailable`, `closed`, `missing` FAIL; any other value WARNs; `--remote` judges a hub's `durability` and `checkpoints` the same way); SessionStart/PostToolUse/Stop hooks in `~/.claude/settings.json`.

## `relay init`

First-run interactive setup. Writes `~/.bot-relay/config.json` (mode 0600) and creates `~/.bot-relay/` (mode 0700). Prints a ready-to-paste `~/.claude.json` MCP server entry.

```
$ relay init
=== relay init (interactive) ===

Transport (stdio/http/both) [both]:
HTTP port [3777]:
HTTP secret (ENTER = generate random 32-byte base64):
Install Claude Code hooks now? (y/N):

✓ Wrote ~/.bot-relay/config.json (mode 0600)
✓ Generated HTTP secret (32 bytes, base64url)
...
```

Non-interactive: `relay init --yes` accepts all defaults and generates a random secret.

Flags:
- `--yes`, `-y` — accept defaults, skip prompts
- `--force` — overwrite an existing config.json
- `--install-hooks` — also install Claude Code hooks to `~/.claude/settings.json`
- `--port N` — set HTTP port (default 3777)
- `--transport stdio|http|both` — default `both`
- `--secret STRING` — provide an explicit HTTP secret (random if omitted)

Refuses when `~/.bot-relay/config.json` already exists unless `--force`.

## `relay test`

Fresh-install self-check. Spawns an isolated relay on a throwaway port + DB, runs a minimal agent-register → send_message → receive round-trip, tears down. Never touches your live `~/.bot-relay/`. Under 2 seconds.

```
$ relay test
=== relay test ===
  PASS  health: version=2.0.2 protocol_version=2.1.0
  PASS  register_agent a: ok
  PASS  register_agent b: ok
  PASS  send_message: id=a1b2c3d4
  PASS  get_messages: delivered: "ping"

Result: PASS
```

For the full 36-tool + CLI battery, use `scripts/smoke-25-tools.sh` (script name is historical — it now exercises all 36 tools; v2.1 Phase 5a, runs in the pre-publish gate).

## `relay generate-hooks`

Emits Claude Code hook JSON for `~/.claude/settings.json`. Two modes:

Default (fragment — merge into an existing settings.json):

```
$ relay generate-hooks
{
  "SessionStart": [ ... ],
  "PostToolUse": [ ... ],
  "Stop": [ ... ]
}
```

`--full` (complete settings.json template — overwrite target):

```
$ relay generate-hooks --full
{ "hooks": { ... } }
```

Paths containing spaces are single-quoted inside the JSON string value per the path-with-spaces discipline (see `docs/post-tool-use-hook.md`).

## `relay backup [--output PATH]`

Snapshot the DB + optional config into a `tar.gz` archive. Safe while the daemon is running (consistent `VACUUM INTO`). Archive is chmod 0600.

Default destination: `~/.bot-relay/backups/relay-backup-<iso>.tar.gz`.

```
$ relay backup
Backup written: ~/.bot-relay/backups/relay-backup-2026-04-18T09-00-00Z.tar.gz (4866 bytes, schema_version=1)
```

Full docs: [`docs/backup-restore.md`](./backup-restore.md).

## `relay restore PATH [--force]`

Restore from a `tar.gz` archive. Safety-backs-up the current DB first; refuses if the daemon appears to be running (`/health` probe) and if the archive's `schema_version` mismatches — `--force` overrides both.

```
$ relay restore ~/.bot-relay/backups/relay-backup-*.tar.gz
Restore complete. schema_version=1, previous DB saved to: ~/.bot-relay/backups/pre-restore-<iso>.tar.gz
```

## `relay where [--json] [--db-path P] [--expect-db PATH]`

Which relay DB this environment resolves to, as the relay's one strict resolver sees it (see [multi-instance.md](./multi-instance.md), "ADR-0048"). Read-only. `--json` prints the result (`kind`: `explicit-db`, `instance`, `flat` or `error`, with `db_path`, `exists`, and the reason on an error) plus the vault directory, the resolver revision, and `build`: the build this `relay` command itself loaded (a content hash of its `dist/`, with commit and build time). `--expect-db PATH` exits 1 unless the result names that DB (compared by real path). `--fields` prints the same answer for a shell script: seven lines (kind, db_path, exists, reason, warning, vault_dir, hook_db), with an empty line where a field does not apply. `hook_db` tells the hooks whether they may read the database with `sqlite3`: exactly one of `sqlite3`, `skip-declared-wasm`, `skip-rlyw` or `skip-unreadable` (`skip-unreadable` on an error), and the hooks read only on `sqlite3`. Line 7 was added after the first six, which keep their positions; a resolved path that contains a line break is refused as an error, because it cannot be carried on one line, and so is one with any other control character (a NUL included); in a reason or warning such a character becomes a space. The hooks read it this way. `--env-keys` lists the environment variables the resolver reads (a JSON array with `--json`). Exit: 0 resolved (and matched), 1 a resolver fault or no match, 2 usage.

## `relay deploy-gate [--label L] [--port N]`

Run it with the NEW build before restarting the daemon onto it. It passes only when the new resolver, given the environment set in the daemon's job, names the DB the running daemon holds open. Read-only. The settings of the shell you run it from play no part.

- **macOS:** the environment comes from `launchctl print` of the loaded job (default label `com.lumiereventures.bot-relay`). It is parsed strictly, by structure: a resolver variable anywhere but the job's own environment section makes the result CANNOT-VERIFY. The plist file must still hold the same resolver variables; if not, it fails with "plist changed since load: bootout/bootstrap first". The job's pid must be the process listening on the port (default 3777). The new resolver's DB must be one of the files that pid has open. The comparison is by device and inode, so any DB name works and unusual file names cannot cause a false match. If `HOME` is not in the job's environment, the gate uses your account's home directory and says so. Just before a PASS, everything is checked again: the job, its pid and start time, its start command, the environment, the listener and the open DB. If the daemon restarted or changed in between, the result is CANNOT-VERIFY; run the gate again.
- **What the job starts (macOS):** a shell or a wrapper can change any setting after launchd has set it, and the gate cannot see that. So `ProgramArguments` must be the full path of `node`, then the full path of a build's `dist/index.js`, then only flags the new build takes. Anything else in front (a shell, a wrapper, a flag of node's own, a relative path) or a `Program` key that names something else is CANNOT-VERIFY. Flags the new build would refuse, and `--help` or `--version`, fail. The gate prints which `dist/index.js` the job starts. It does not require that to be the build you run the gate from: check that line yourself.
- **Linux:** the environment of the process listening on the port (`/proc/PID/environ`). No service manager is modelled, so a match is CANNOT-VERIFY; a mismatch fails.
- **The config file and the key file:** `RELAY_CONFIG_PATH` and `RELAY_ENCRYPTION_KEYRING_PATH` are held to the same rules as the resolver's variables. A value that is not a full path fails, because the new build would refuse to start with it. An empty value counts as not set, and a value that holds a line break is CANNOT-VERIFY.
- **Printed:** the resolver's variables (`relay where --env-keys`), and those two settings by name, never their value. Of the start command, the paths of `node` and `dist/index.js` and the names of the flags. Nothing else of the daemon's job.
- **Not covered:** a doorbell job. Check the four path settings (`RELAY_HOME`, `RELAY_DB_PATH`, `RELAY_CONFIG_PATH`, `RELAY_ENCRYPTION_KEYRING_PATH`) in its plist by hand: with a relative one it does not start (exit 1). Nor `NODE_OPTIONS` in the daemon's job: it can make node load other code first, and the gate does not look at it.

Exit: 0 PASS, 1 FAIL, 3 CANNOT-VERIFY (for example: not a loaded launchd job, an environment it cannot parse unambiguously, a resolver variable set with `launchctl setenv`, or the WASM driver, which holds no DB file open), 2 usage.

## `relay fleet [--connectors | --deploy-check] [--json] [--db-path P]`

Lists every window binding the relay has recorded, with each window's liveness derived at read time. Read-only.

**`--connectors`** (ADR-0047) lists every relay connector process on this host and says whether it runs the build that is installed. Each connector is judged on what it LOADED at start (its code and its dependencies) against the install it was loaded from, recomputed from that install's content:

- `CURRENT`: it runs the installed build. The only verdict that passes.
- `STALE`: its code or dependencies differ from the install. Restart that window.
- `UNKNOWN`: it wrote no connector row (it predates the build stamp, or writes to another DB), it runs an unstamped build, its dependencies could not be identified (only npm installs are supported), or it is a node process that cannot be classified.
- `INSTALL INCONSISTENT`: the install itself fails its check (`npm run build`).
- `NO CONNECTOR`: a live bound window with no relay connector process under it at all (MCP-mute, OR HTTP-configured: see the known gap below). Shown only when every process under the window was classified.

The set covers every connector PROCESS on the host plus every live connector row. A connector that no binding names is labelled `UNBOUND` and judged like any other. The daemon gets the same comparison, on its `/health` build against its own install ("not restarted after the install" when STALE). A connector running another node than the one on PATH, or loaded from another install than the daemon's, gets a warning, never a different verdict. `--json` emits the whole judgement (`connectors`, `windows`, `daemon`, `failing`). It exits 0 whenever it could read the board; the gate is `--deploy-check`.

A connector is recognised from the process table: a node process whose script (the first argument that is not a node option) resolves, as a real path, to `<install>/dist/index.js`, where `<install>/package.json` is named `bot-relay-mcp`. On macOS, `ps` joins arguments with spaces, so the script is found by existence: exactly one space-joined prefix of the arguments must be an existing file, or the process is `UNKNOWN`. Any process holding a TCP listen socket (the daemon) is never a connector. No process environment is read.

**`--deploy-check`** answers "is this deploy finished?" with the same engine. It is PASS (exit 0) only when every connector on the host (bound or `UNBOUND`), every live bound window and the daemon read `CURRENT`, and a second look, taken just before the PASS, agrees with the first. Otherwise it is FAIL (exit 1), with each offender named (verdict, pid, agent or `UNBOUND`, install, reason), or CANNOT-VERIFY (exit 3) when the two looks disagree (a window restarted in between: run it again) or the board cannot be read (no DB, the process table, the listeners, or the daemon's `/health`). A daemon that answers but predates the build stamp is a FAIL, not a CANNOT-VERIFY. A deploy is complete when `relay fleet --deploy-check` exits 0. `relay deploy-gate` is unchanged: it answers a different question, before the restart (will the new daemon open the same DB).

**Known gap, VIA DAEMON:** an agent configured to reach the relay over HTTP runs no relay process of its own, so its window reads `NO CONNECTOR` and fails the deploy check. Recognising it (a throttled `last_http_auth_at` on the agent, shown as "via daemon" with its age) will be built when the first HTTP-configured agent appears, or when an external user is confirmed to run one.

## `relay help`

Prints the subcommand list. `relay <sub> --help` prints per-subcommand help.

## Related

- `src/cli/*` — per-subcommand implementations
- `bin/relay` — unified entry point (dispatcher)
- `tests/v2-1-cli-tooling.test.ts` — 12 integration tests
